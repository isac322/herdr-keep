package io.github.isac322.keep.ui.sidebar

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.ProjectCatalog
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.UnifiedProject
import io.github.isac322.keep.data.buildProjectCatalog
import io.github.isac322.keep.data.str
import io.github.isac322.keep.data.get

internal data class SidebarRow(val session: Session, val project: UnifiedProject?, val projectName: String, val title: String, val agentName: String)

internal data class SidebarWording(
    val noProject: String = "",
    val project: String = "",
    val shell: String = "",
    val untitled: String = "",
    val newShell: String = "",
    val newAgentSession: (String) -> String = { "" },
)

internal data class SidebarAgent(
    val name: String,
    val icon: String? = null,
    val transcriptFirst: Boolean = false,
    val prefixes: List<String> = emptyList(),
    val genericTokens: List<String> = emptyList(),
    val marks: List<String> = emptyList(),
    val spinnerClasses: List<String> = emptyList(),
    val configurableSpinner: Boolean = false,
)

private val userHostTitle = Regex("[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(?::.*)?")
private val pathTitle = Regex("(?:~|/)[^\\s]*")
private val worktreeTitle = Regex("(?:keep|t3)-(?:\\d{8,}-[0-9a-f]{4,}(?:-[0-9a-f]{4,})?|[a-z0-9]{6,})", RegexOption.IGNORE_CASE)
private val tabPlaceholder = Regex("(?:\\d+|(?:tab|thread)\\s+\\d+|new thread|keep-dormant)", RegexOption.IGNORE_CASE)
private val genericBranch = Regex("(?:main|master|develop|trunk|head|(?:keep|t3)[/-]\\d{8,}(?:-[0-9a-f]{4,}){0,2})", RegexOption.IGNORE_CASE)
private val newlines = Regex("[\\r\\n\\t]+")
private val spinnerToken = Regex("[^\\p{L}\\p{N}]{1,2}\\s+")
private const val statusMarks = "✳✶✻✽✦✧✓✔✕✖✗✘⚙●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~⏸…❏"
private val spinnerClasses = mapOf("braille" to "\\u2800-\\u28ff", "pua" to "\\uE000-\\uF8FF\\x{F0000}-\\x{FFFFD}", "status" to statusMarks)

internal class SidebarAgents(private val agents: Map<String, SidebarAgent> = emptyMap()) {
    private val tokens = agents.values.flatMap { it.genericTokens }.mapTo(hashSetOf()) { it.lowercase() }.apply {
        addAll(listOf("terminal", "zsh", "bash", "sh", "fish", "tmux", "login"))
    }
    private val prefixes = agents.values.flatMap { it.prefixes }.distinct().sortedByDescending(String::length)
        .takeIf { it.isNotEmpty() }?.joinToString("|", prefix = "^(?:", postfix = ")\\s*[>:|·-]\\s*") { Regex.escape(it) }
        ?.let { Regex(it, RegexOption.IGNORE_CASE) }
    private val marksByAgent = agents.mapValues { (_, spec) -> spec.marks.map { it to spec.configurableSpinner } }
    private val allMarks = marksByAgent.values.flatten()
    private val spins = agents.mapValues { (_, agent) -> spinPattern(agent.spinnerClasses) }
    private val genericSpin = spinPattern(emptyList())

    fun get(id: String?): SidebarAgent? = id?.let(agents::get)

    private fun spinPattern(classes: List<String>): Regex {
        val chars = if (classes.isEmpty()) spinnerClasses.values.joinToString("") else classes.joinToString("") { spinnerClasses[it].orEmpty() }
        return Regex("^(?:⚙\\uFE0F|[\\s$chars])+")
    }

    private fun stripMarks(s: String, id: String?): String {
        val marks = id?.let(marksByAgent::get) ?: allMarks
        for ((mark, configurable) in marks) {
            if (!s.startsWith(mark)) continue
            val rest = s.substring(mark.length)
            if (rest.isEmpty()) return ""
            if (!rest.first().isWhitespace() && rest.first() !in ">:|·-") continue
            val trimmed = rest.trimStart().let {
                if (it.firstOrNull()?.let { ch -> ch in ">:|·-" } == true) it.drop(1).trimStart() else it
            }
            return if (configurable) spinnerToken.find(trimmed)?.takeIf { it.range.first == 0 }
                ?.let { trimmed.substring(it.range.last + 1) } ?: trimmed else trimmed
        }
        return s
    }

    fun cleanTitle(raw: String?, session: Session): String? {
        var title = raw?.replace(newlines, " ")?.trim()?.takeIf(String::isNotEmpty) ?: return null
        val spin = session.agent?.let(spins::get) ?: genericSpin
        for (attempt in 0 until 4) {
            var next = spin.replaceFirst(title, "").trim()
            next = spin.replaceFirst(stripMarks(next, session.agent), "").trim()
            next = prefixes?.replaceFirst(next, "")?.trim() ?: next
            if (next == title) break
            title = next
        }
        if (title.isEmpty() || title.lowercase() in tokens || tabPlaceholder.matches(title) || userHostTitle.matches(title) ||
            worktreeTitle.matches(title) || pathTitle.matches(title) ||
            title == pathLeaf(session.cwd) || title == pathLeaf(session.spaceFolder) || title == session.spaceName
        ) return null
        val count = title.codePointCount(0, title.length)
        return if (count > 84) title.substring(0, title.offsetByCodePoints(0, 83)) + "…" else title
    }
}

private fun pathLeaf(path: String?): String? = path?.trimEnd('/', '\\')?.substringAfterLast('/')?.substringAfterLast('\\')
internal fun SidebarWording.projectName(project: UnifiedProject?): String = when {
    project?.isScratch == true -> noProject
    else -> project?.name?.takeIf(String::isNotBlank) ?: this.project
}

internal fun sidebarRow(s: Session, project: UnifiedProject?, agents: SidebarAgents, wording: SidebarWording): SidebarRow {
    val spec = agents.get(s.agent)
    val agentName = spec?.name ?: s.agent?.takeIf { it != "shell" } ?: wording.shell
    val manual = s.titleSource == "manual"
    val tabName = s.tabName?.trim()?.takeUnless {
        it.isEmpty() || it == s.spaceName || tabPlaceholder.matches(it) || worktreeTitle.matches(it)
    }
    val storedTitle = s.raw["title"].str()
    val resolved = if (manual) storedTitle?.takeIf(String::isNotBlank) ?: tabName else {
        val transcript = agents.cleanTitle(s.transcriptTitle, s)
        val osc = agents.cleanTitle(s.terminalTitle, s)
        val meta = storedTitle ?: s.title.takeUnless { it == "Untitled" || it == s.snapshotTitle }
        (if (spec?.transcriptFirst == true) transcript ?: osc else osc ?: transcript) ?: tabName
            ?: agents.cleanTitle(meta, s) ?: agents.cleanTitle(s.snapshotTitle.takeIf { s.unloaded }, s)
    }
    val promoted = if (resolved == null && !manual) s.branch?.trim()?.takeUnless { it.isEmpty() || genericBranch.matches(it) } else null
    val title = resolved ?: promoted ?: when {
        manual -> wording.untitled
        s.agent == null || s.agent == "shell" -> wording.newShell
        else -> wording.newAgentSession(agentName)
    }
    val projectName = if (s.isScratch) wording.noProject else project?.name?.takeIf(String::isNotBlank)
        ?: s.spaceName?.takeIf(String::isNotBlank) ?: wording.project
    return SidebarRow(s, project, projectName, title, agentName)
}

internal class ThreadListData(val catalog: ProjectCatalog, val active: List<SidebarRow>, val archived: List<SidebarRow>)

@Composable
internal fun rememberThreadListData(state: HubState, settings: Settings, assets: SidebarAssets): ThreadListData {
    val wording = rememberSidebarWording()
    val grouping = settings.sidebarProjectGroupingMode
    val sort = settings.sidebarThreadSortOrder
    val catalog = remember(state.sessions, state.projects, state.gitByCore, grouping) { buildProjectCatalog(state, grouping) }
    return remember(catalog, state.sessions, state.archived, sort, assets, wording) {
        val byKey = catalog.projects.associateBy { it.key }
        fun row(s: Session) = sidebarRow(s, catalog.projectKeyBySession[s.key]?.let(byKey::get), assets.agents, wording)
        ThreadListData(catalog, orderThreads(state.sessions, sort == "created_at").map(::row), state.archived.map(::row))
    }
}
