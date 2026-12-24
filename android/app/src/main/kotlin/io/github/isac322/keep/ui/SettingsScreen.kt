package io.github.isac322.keep.ui

import io.github.isac322.keep.core.Shelf
import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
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
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.automirrored.outlined.ViewSidebar
import androidx.compose.material3.Icon
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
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
import io.github.isac322.keep.ui.keybar.KeyBarStyle
import io.github.isac322.keep.ui.keybar.customizable
import io.github.isac322.keep.ui.keybar.defaultKeys
import io.github.isac322.keep.ui.keybar.keyBarConfig
import io.github.isac322.keep.ui.keybar.KeyBarDiscardDialog
import io.github.isac322.keep.ui.keybar.KeyBarEditorDraft
import io.github.isac322.keep.ui.keybar.KeyBarEditorScreen
import io.github.isac322.keep.ui.keybar.rememberKeyBarEditorDraft
import io.github.isac322.keep.ui.sidebar.RailWidthDp
import kotlin.math.roundToInt

@Composable
internal fun SettingsScreen(
    app: KeepApp,
    selected: SettingsCategory?,
    onSelect: (SettingsCategory?) -> Unit,
    onBack: () -> Unit,
    routeActive: Boolean,
) {
    val settings by app.store.settings.collectAsState()
    val context = LocalContext.current
    val version = remember(context) { context.packageManager.getPackageInfo(context.packageName, 0).versionName.orEmpty() }
    val listScroll = rememberScrollState()
    val motion = LocalKeepMotion.current
    val keyBarDraft = rememberKeyBarEditorDraft(app)
    val exitSettings: () -> Unit = { keyBarDraft.requestLeave(app, onBack) }

    BoxWithConstraints(Modifier.fillMaxSize().background(K.canvas)) {
        val expanded = maxWidth >= 600.dp
        val terminalWidth = if (expanded) maxWidth - RailWidthDp.dp else maxWidth
        val backToList: () -> Unit = { onSelect(null) }
        BackHandler(
            enabled = routeActive && (expanded || selected != SettingsCategory.KeyBar),
            onBack = if (!expanded && selected != null) backToList else exitSettings,
        )

        if (expanded) {
            Column(Modifier.fillMaxSize()) {
                KeepPageHeader(stringResource(R.string.st_title), exitSettings)
                Row(Modifier.fillMaxSize()) {
                    val detail = selected ?: SettingsCategory.Sidebar
                    SettingsDestinations(app, settings, version, detail, listScroll, Modifier.width(320.dp).background(K.chrome), onSelect)
                    AnimatedContent(
                        targetState = detail,
                        modifier = Modifier.weight(1f).fillMaxHeight().clipToBounds(),
                        transitionSpec = { motion.fadeThrough() },
                        label = "Settings detail",
                    ) { category ->
                        SettingsPane(category, app, settings, version, terminalWidth, keyBarDraft,
                            expanded = true, routeActive = routeActive && category == detail, onBack = exitSettings)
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
                        KeepPageHeader(stringResource(R.string.st_title), exitSettings)
                        SettingsDestinations(app, settings, version, null, listScroll, Modifier.fillMaxWidth(), onSelect)
                    } else {
                        if (!category.hasOwnScreen) KeepPageHeader(stringResource(category.title), backToList)
                        SettingsPane(category, app, settings, version, terminalWidth, keyBarDraft,
                            expanded = false, routeActive = routeActive && category == selected, onBack = backToList)
                    }
                }
            }
        }
    }
    if (routeActive) KeyBarDiscardDialog(keyBarDraft, app)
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
            .widthIn(max = 640.dp).fillMaxWidth().padding(bottom = 24.dp),
    ) {
        for (section in SettingsSection.entries) {
            GroupHeader(stringResource(section.title))
            for (category in section.categories) {
                Destination(category, category.summary(app, settings, version), category == detail, showChevron = detail == null) {
                    onSelect(category)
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
    terminalWidth: Dp,
    keyBarDraft: KeyBarEditorDraft,
    expanded: Boolean,
    routeActive: Boolean,
    onBack: () -> Unit,
) {
    Column(Modifier.fillMaxSize().background(K.canvas)) {
        // The key bar editor has actions in its own header.
        if (expanded && category != SettingsCategory.KeyBar) KeepPageHeader(stringResource(category.title), onBack = null)
        when (category) {
            SettingsCategory.Machines -> MachinesScreen(app, onBack = if (expanded) null else onBack, embedded = expanded)
            SettingsCategory.Archived -> ArchivedScreen(app, onBack = onBack, embedded = expanded)
            SettingsCategory.KeyBar -> KeyBarEditorScreen(
                app, onBack = onBack, sessionWidth = terminalWidth, embedded = expanded,
                editorDraft = keyBarDraft, routeActive = routeActive,
            )
            else -> SettingsDetail(category, app, settings, version)
        }
    }
}

internal enum class SettingsCategory(@StringRes val title: Int, val icon: ImageVector, val hasOwnScreen: Boolean = false) {
    Sidebar(R.string.st_sidebar, Icons.AutoMirrored.Outlined.ViewSidebar),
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
    SettingsCategory.Sidebar -> listOf(
        stringResource(if (settings.boringSidebarEnabled) R.string.j_by_project else R.string.j_by_status),
        stringResource(if (settings.sidebarThreadSortOrder == "created_at") R.string.st_created else R.string.st_activity),
        stringResource(when (settings.timestampFormat) {
            "12h" -> R.string.st_twelve_hour
            "24h" -> R.string.st_twenty_four_hour
            else -> R.string.st_relative
        }),
    ).joinToString(" · ")
    SettingsCategory.Emphasis -> stringResource(when (settings.subtabsPlacement) {
        "header" -> R.string.st_header
        "overlay" -> R.string.st_overlay
        else -> R.string.st_auto
    })
    SettingsCategory.Appearance -> {
        val theme = when (settings.appearance) {
            "dark" -> R.string.st_dark
            "light" -> R.string.st_light
            else -> R.string.st_summary_system_theme
        }
        val language = when (LocaleSupport.selected(LocalContext.current, settings.language)) {
            "en" -> R.string.st_english
            "ko" -> R.string.st_korean
            else -> R.string.st_summary_system_language
        }
        stringResource(R.string.st_summary_pair, stringResource(theme), stringResource(language))
    }
    SettingsCategory.Terminal -> stringResource(
        R.string.st_summary_pair,
        stringResource(if (settings.fitMode == FitMode.Phone) R.string.st_fit_phone else R.string.st_fit_desktop),
        stringResource(R.string.st_sp, settings.fontSizeSp),
    )
    SettingsCategory.KeyBar -> {
        val style = KeyBarStyle.of(settings.keyLayout)
        val custom = remember(settings.keyBar, style) { style.customizable && settings.keyBarConfig() != style.defaultKeys }
        val title = stringResource(style.title)
        if (custom) stringResource(R.string.st_summary_pair, title, stringResource(R.string.st_summary_custom)) else title
    }
    SettingsCategory.Alerts -> stringResource(
        R.string.st_summary_pair,
        stringResource(if (settings.backgroundAlerts) R.string.st_summary_background_on else R.string.st_summary_background_off),
        stringResource(if (settings.alertOnDone) R.string.st_summary_turn_alerts_on else R.string.st_summary_turn_alerts_off),
    )
    SettingsCategory.Confirmations -> {
        val prompts = listOfNotNull(
            R.string.st_confirm_unpin.takeIf { settings.confirmThreadUnpin },
            R.string.st_confirm_archive.takeIf { settings.confirmThreadArchive },
            R.string.st_confirm_delete.takeIf { settings.confirmThreadDelete },
        )
        when (prompts.size) {
            0 -> stringResource(R.string.st_summary_confirm_none)
            3 -> stringResource(R.string.st_summary_confirm_all)
            else -> prompts.map { stringResource(it) }.joinToString(" · ")
        }
    }
    SettingsCategory.Machines -> {
        val machines by app.store.machines.collectAsState()
        stringResource(R.string.st_summary_machine_count, machines.size)
    }
    SettingsCategory.Archived -> {
        val state by app.hub.state.collectAsState()
        stringResource(R.string.st_summary_archive_count, state.sessions.count { it.shelf == Shelf.ARCHIVED })
    }
    SettingsCategory.About -> stringResource(R.string.st_version, version)
}

@Composable
private fun SettingsDetail(
    category: SettingsCategory,
    app: KeepApp,
    settings: Settings,
    version: String,
) {
    val update = app.store::updateSettings
    val scroll = rememberScrollState()
    Column(
        Modifier.fillMaxSize().verticalScroll(scroll).wrapContentWidth()
            .widthIn(max = 640.dp).fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 24.dp),
    ) {
        when (category) {
            SettingsCategory.Sidebar -> SidebarSettings(settings, update)
            SettingsCategory.Emphasis -> EmphasisSettings(settings, update)
            SettingsCategory.Appearance -> AppearanceSettings(settings, update)
            SettingsCategory.Terminal -> TerminalSettings(settings, update)
            SettingsCategory.Alerts -> {
                NotificationPermissionNotice()
                SettingsGroup {
                    Toggle(R.string.st_background_alerts, R.string.st_background_alerts_desc, settings.backgroundAlerts) { value ->
                        update { it.copy(backgroundAlerts = value) }
                        WatchService.sync(app)
                    }
                    GroupDivider()
                    Toggle(R.string.st_alert_on_done, R.string.st_alert_on_done_desc, settings.alertOnDone) { value ->
                        update { it.copy(alertOnDone = value) }
                    }
                }
            }
            SettingsCategory.Confirmations -> ConfirmationSettings(settings, update)
            SettingsCategory.About -> {
                var licenses by rememberSaveable { mutableStateOf(false) }
                SettingsGroup {
                    Box(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 10.dp),
                        contentAlignment = Alignment.CenterStart) {
                        Text(stringResource(R.string.st_version, version), color = K.fg, fontSize = 15.sp)
                    }
                    GroupDivider()
                    GroupLink(stringResource(R.string.st_licenses)) { licenses = true }
                }
                if (licenses) LicenseNotices { licenses = false }
            }
            SettingsCategory.KeyBar, SettingsCategory.Machines, SettingsCategory.Archived -> Unit
        }
    }
}

@Composable
private fun SidebarSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    GroupHeader(stringResource(R.string.st_organization))
    SettingsGroup {
        Toggle(R.string.st_group_projects, R.string.st_group_projects_desc, settings.boringSidebarEnabled) { value ->
            update { it.copy(boringSidebarEnabled = value) }
        }
        GroupDivider()
        Choice(R.string.st_group_by, R.string.st_group_by_desc, settings.sidebarProjectGroupingMode,
            "repository" to R.string.st_repository, "repository_path" to R.string.st_repo_path, "separate" to R.string.st_separate,
        ) { value -> update { it.copy(sidebarProjectGroupingMode = value) } }
        GroupDivider()
        Choice(R.string.st_sort_by, R.string.st_sort_by_desc, settings.sidebarThreadSortOrder,
            "updated_at" to R.string.st_activity, "created_at" to R.string.st_created,
        ) { value -> update { it.copy(sidebarThreadSortOrder = value) } }
    }
    Spacer(Modifier.height(16.dp))
    SettingsGroup {
        Choice(R.string.st_time_display, R.string.st_time_display_desc, settings.timestampFormat,
            "relative" to R.string.st_relative, "12h" to R.string.st_twelve_hour, "24h" to R.string.st_twenty_four_hour,
        ) { value -> update { it.copy(timestampFormat = value) } }
    }
}

@Composable
private fun EmphasisSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    SettingsGroup {
        Choice(R.string.st_subtabs, R.string.st_subtabs_desc, settings.subtabsPlacement,
            "auto" to R.string.st_auto, "header" to R.string.st_header, "overlay" to R.string.st_overlay,
        ) { value -> update { it.copy(subtabsPlacement = value) } }
    }
}

@Composable
private fun AppearanceSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    val context = LocalContext.current
    SettingsGroup {
        Choice(R.string.st_theme, R.string.st_theme_desc, settings.appearance,
            "system" to R.string.st_follow_system, "dark" to R.string.st_dark, "light" to R.string.st_light,
        ) { value -> update { it.copy(appearance = value) } }
        GroupDivider()
        Choice(R.string.st_language, R.string.st_language_desc, LocaleSupport.selected(context, settings.language),
            "system" to R.string.st_follow_system, "en" to R.string.st_english, "ko" to R.string.st_korean,
        ) { value ->
            update { it.copy(language = value) }
            LocaleSupport.apply(context, value)
        }
        GroupDivider()
        Toggle(R.string.st_project_icons, R.string.st_project_icons_desc, settings.showRepoFavicons) { value ->
            update { it.copy(showRepoFavicons = value) }
        }
    }
}

@Composable
private fun ConfirmationSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    GroupHeader(stringResource(R.string.st_confirm_actions))
    SettingsGroup {
        Toggle(R.string.st_confirm_unpin, R.string.st_confirm_unpin_desc, settings.confirmThreadUnpin) { value ->
            update { it.copy(confirmThreadUnpin = value) }
        }
        GroupDivider()
        Toggle(R.string.st_confirm_archive, R.string.st_confirm_archive_desc, settings.confirmThreadArchive) { value ->
            update { it.copy(confirmThreadArchive = value) }
        }
        GroupDivider()
        Toggle(R.string.st_confirm_delete, R.string.st_confirm_delete_desc, settings.confirmThreadDelete) { value ->
            update { it.copy(confirmThreadDelete = value) }
        }
    }
}

@Composable
private fun TerminalSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    SettingsGroup {
        Choice(R.string.st_terminal_size, R.string.st_terminal_size_desc, settings.fitMode,
            FitMode.Phone to R.string.st_fit_phone, FitMode.Desktop to R.string.st_fit_desktop,
        ) { mode -> update { it.copy(fitMode = mode) } }
        GroupDivider()
        FontSize(settings.fontSizeSp) { size -> update { it.copy(fontSizeSp = size) } }
    }
}

private const val MinFontSp = 7f
private const val MaxFontSp = 22f

@Composable
private fun FontSize(size: Float, onChange: (Float) -> Unit) {
    // Saved when the finger lifts: each saved size resizes the remote terminal.
    var draft by remember(size) { mutableFloatStateOf(size) }
    val label = stringResource(R.string.st_font_size)
    val value = stringResource(R.string.st_sp, draft)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            SettingLabel(R.string.st_font_size, R.string.st_font_size_desc, Modifier.weight(1f))
            Text(value, color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.Medium, maxLines = 1,
                style = TextStyle(fontFeatureSettings = "tnum"))
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            KIcon(Icons.Default.Remove, stringResource(R.string.st_smaller_text),
                { onChange((size - 0.5f).coerceAtLeast(MinFontSp)) }, enabled = size > MinFontSp)
            Slider(
                value = draft,
                onValueChange = { draft = (it * 2).roundToInt() / 2f },
                modifier = Modifier.weight(1f).semantics { contentDescription = label; stateDescription = value },
                valueRange = MinFontSp..MaxFontSp,
                onValueChangeFinished = { if (draft != size) onChange(draft) },
                colors = SliderDefaults.colors(thumbColor = K.accent, activeTrackColor = K.accent, inactiveTrackColor = K.raised),
            )
            KIcon(Icons.Default.Add, stringResource(R.string.st_larger_text),
                { onChange((size + 0.5f).coerceAtMost(MaxFontSp)) }, enabled = size < MaxFontSp)
        }
        Box(
            Modifier.fillMaxWidth().clip(KShape.control).background(Color(K.termBg)).heightIn(min = 80.dp)
                .padding(horizontal = 12.dp, vertical = 8.dp).clearAndSetSemantics {},
            contentAlignment = Alignment.CenterStart,
        ) {
            Text(stringResource(R.string.st_font_preview), color = Color(K.termFg), fontFamily = TermMono, fontSize = draft.sp,
                maxLines = 2, softWrap = false, overflow = TextOverflow.Clip)
        }
    }
}

/** A page with a way back sits under a bar; a page beside its list or menu only needs its name. */
@Composable
internal fun KeepPageHeader(title: String, onBack: (() -> Unit)?, trailing: @Composable () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().then(if (onBack != null) Modifier.background(K.chrome) else Modifier).heightIn(min = 52.dp),
        verticalAlignment = Alignment.CenterVertically) {
        if (onBack != null) KIcon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.st_back), onBack, tint = K.fg)
        else Spacer(Modifier.width(16.dp))
        Text(title, color = K.fg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold,
            modifier = Modifier.weight(1f).padding(top = 8.dp, bottom = 8.dp, end = 12.dp).semantics { heading() },
        )
        trailing()
    }
}

@Composable
internal fun GroupHeader(text: String) {
    Box(Modifier.semantics(mergeDescendants = true) { heading() }) { SectionHeader(text) }
}

/** Rows that belong together, on one tone. Put a [GroupDivider] between rows. */
@Composable
internal fun SettingsGroup(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Column(modifier.fillMaxWidth().clip(KShape.panel).background(K.chrome), content = content)
}

@Composable
internal fun GroupDivider() = Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp).height(1.dp).background(K.border))

/** Row of a [SettingsGroup] that opens something. */
@Composable
internal fun GroupLink(label: String, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = K.fg, fontSize = 15.sp, modifier = Modifier.weight(1f))
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = K.muted, modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun SettingLabel(@StringRes title: Int, @StringRes description: Int, modifier: Modifier = Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(stringResource(title), color = K.fg, fontSize = 15.sp)
        Text(stringResource(description), color = K.muted, fontSize = 13.sp)
    }
}

@Composable
private fun Toggle(@StringRes title: Int, @StringRes description: Int, value: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().toggleable(value, role = Role.Switch, onValueChange = onChange)
            .heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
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
    val index = options.indexOfFirst { it.first == value }
    val position = animateFloatAsState(index.coerceAtLeast(0).toFloat(), LocalKeepMotion.current.snappy(), label = "Choice")
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val fill = K.selected
    val edge = K.ring
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SettingLabel(title, description)
        Row(
            Modifier.fillMaxWidth().height(IntrinsicSize.Min).clip(KShape.control).background(K.raised).drawBehind {
                if (index < 0) return@drawBehind
                val width = size.width / options.size
                val start = position.value * width
                val left = if (rtl) size.width - start - width else start
                val stroke = 1.dp.toPx()
                val corner = CornerRadius(10.dp.toPx())
                drawRoundRect(fill, Offset(left, 0f), Size(width, size.height), corner)
                drawRoundRect(edge, Offset(left + stroke / 2, stroke / 2), Size(width - stroke, size.height - stroke), corner,
                    style = Stroke(stroke))
            }.selectableGroup(),
        ) {
            for ((option, label) in options) {
                val selected = option == value
                Box(
                    Modifier.weight(1f).fillMaxHeight().heightIn(min = 48.dp).clip(KShape.control)
                        .selectable(selected, role = Role.RadioButton) { if (!selected) onChange(option) }
                        .padding(horizontal = 6.dp, vertical = 8.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(stringResource(label), color = if (selected) K.fg else K.muted, fontSize = 13.sp,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium, textAlign = TextAlign.Center)
                }
            }
        }
    }
}

@Composable
private fun Destination(category: SettingsCategory, summary: String, active: Boolean, showChevron: Boolean, onClick: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val requester = remember { BringIntoViewRequester() }
    LaunchedEffect(active) {
        if (active) {
            withFrameNanos { }
            requester.bringIntoView()
        }
    }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 8.dp).clip(KShape.control)
            .background(if (active) K.selected else Color.Transparent)
            .then(if (focused) Modifier.border(2.dp, K.ring, KShape.control) else Modifier)
            .bringIntoViewRequester(requester).onFocusChanged { focused = it.isFocused }
            .clickable(role = Role.Button, onClick = onClick).semantics { selected = active }
            .heightIn(min = 60.dp).padding(horizontal = 8.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(category.icon, null, tint = if (active) K.accentText else K.muted, modifier = Modifier.size(20.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(stringResource(category.title), color = K.fg, fontSize = 15.sp,
                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium)
            Text(summary, color = if (active) K.fg else K.muted, fontSize = 13.sp,
                maxLines = if (showChevron) 1 else 2, overflow = TextOverflow.Ellipsis)
        }
        if (showChevron) Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = K.muted, modifier = Modifier.size(20.dp))
    }
}
