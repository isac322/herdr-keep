package io.github.isac322.keep.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

fun JsonElement?.obj(): JsonObject? = this as? JsonObject
fun JsonElement?.arr(): JsonArray? = this as? JsonArray
fun JsonElement?.str(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.content
fun JsonElement?.long(): Long? = (this as? JsonPrimitive)?.longOrNull ?: (this as? JsonPrimitive)?.doubleOrNull?.toLong()
fun JsonElement?.bool(): Boolean? = (this as? JsonPrimitive)?.booleanOrNull
operator fun JsonElement?.get(key: String): JsonElement? = (this as? JsonObject)?.get(key)?.takeIf { it !is JsonNull }

/** Attention classes, most urgent first (protocol/session_semantics.json). */
enum class Attention(val rank: Int, val label: String) {
    Approval(6, "Needs approval"),
    Input(5, "Waiting for you"),
    Failed(4, "Failed"),
    Woke(3, "Woke"),
    PlanReady(2, "Plan ready"),
    None(0, "");

    val needsYou get() = this != None

    companion object {
        fun of(kind: String?): Attention = when (kind) {
            "pending_approval" -> Approval
            "awaiting_input" -> Input
            "failed" -> Failed
            "woke" -> Woke
            "plan_ready" -> PlanReady
            else -> None
        }
    }
}

enum class Shelf { Active, Pinned, Snoozed, Settled, Archived;
    companion object {
        fun of(s: String?) = when (s) {
            "pinned" -> Pinned
            "snoozed" -> Snoozed
            "settled" -> Settled
            "archived" -> Archived
            else -> Active
        }
    }
}

data class ChildAgent(
    val address: String,
    val name: String?,
    val agent: String?,
    val status: String?,
    val detached: Boolean,
)

data class PrimaryAttention(
    val kind: String,
    val urgencyRank: Int,
    val elevatesInActive: Boolean,
    val sinceMs: Long?,
    val source: String?,
    /** The helper that asks, as in [ChildAgent.address]. Null when the thread itself asks, and on older daemons. */
    val childAddress: String? = null,
)

data class WakeSignal(val sequence: Long, val origin: String?, val atMs: Long?)

data class PullRequest(
    val branch: String?,
    val number: Long?,
    val state: String?,
    val draft: Boolean,
    val additions: Long,
    val deletions: Long,
    val causedSettleAt: Long?,
)

internal fun parsePullRequest(value: JsonElement?) = PullRequest(
    branch = value["branch"].str(),
    number = value["number"].long()?.takeIf { it > 0 },
    state = value["state"].str(),
    draft = value["isDraft"].bool() == true,
    additions = value["additions"].long() ?: 0,
    deletions = value["deletions"].long() ?: 0,
    causedSettleAt = value["causedSettleAt"].long(),
)

data class GitInfo(
    val cwd: String,
    val canonicalCwd: String?,
    val root: String?,
    val commonDir: String?,
    val branch: String?,
    val isGit: Boolean,
    val isWorktree: Boolean,
    val repoIdentity: String?,
    val remoteSlug: String?,
)

internal fun parseGitInfo(value: JsonElement?, cwd: String) = GitInfo(
    cwd = value["cwd"].str()?.takeIf(String::isNotBlank) ?: cwd,
    canonicalCwd = value["canonicalCwd"].str()?.takeIf(String::isNotBlank),
    root = value["root"].str()?.takeIf(String::isNotBlank),
    commonDir = value["commonDir"].str()?.takeIf(String::isNotBlank),
    branch = value["branch"].str()?.takeIf(String::isNotBlank),
    isGit = value["isGit"].bool() == true,
    isWorktree = value["isWorktree"].bool() == true,
    repoIdentity = value["repoIdentity"].str()?.takeIf(String::isNotBlank),
    remoteSlug = value["remoteSlug"].str()?.takeIf(String::isNotBlank),
)

/** One Keep thread (a herdr-app tab) as the phone shows it. */
data class Session(
    /** Stable key across machines: `<coreId>/<tabId>`. */
    val key: String,
    val tabId: String,
    val spaceId: String?,
    val coreId: String,
    /** Peer alias for RPC targeting; null for the hub machine itself. */
    val peerAlias: String?,
    /** The phone-side machine connection that reaches this session. */
    val connId: String,
    val machineName: String,
    val title: String,
    val agent: String?,
    val cwd: String?,
    val branch: String?,
    val shelf: Shelf,
    val unloaded: Boolean,
    val working: Boolean,
    val activity: String,
    val attention: Attention,
    val unread: Boolean,
    val lastTurn: Long,
    val seenTurn: Long,
    val updatedAt: Long,
    val lastActivityAt: Long,
    val snoozedUntil: Long?,
    val pinnedAt: Long?,
    val children: List<ChildAgent>,
    val childrenWorking: Int,
    val childrenAttention: Int,
    val settleNeedsConfirm: Boolean,
    val raw: JsonObject,
    val createdAt: Long = 0,
    val settledAt: Long? = null,
    val archivedAt: Long? = null,
    val primaryAttention: PrimaryAttention? = null,
    val ownActivity: String = activity,
    val workingSince: Long? = null,
    val workingLeftAt: Long? = null,
    val awaitingChildrenSince: Long? = null,
    val childrenTotal: Int = children.size,
    val childrenFailed: Int = 0,
    val recentChildFailure: Boolean = false,
    val canArchive: Boolean = true,
    /** keepd `guards.archiveBlockedReason`: self_busy | child_attention | child_working | children_active. */
    val archiveBlockedReason: String? = null,
    val activeChildCount: Int = 0,
    /** Null on older daemons; an empty list means this thread did not push any PRs. */
    val trackedPrs: List<PullRequest>? = null,
    val branchPr: PullRequest? = null,
    val isScratch: Boolean = false,
    val isWorktree: Boolean = false,
    val titleSource: String? = null,
    val transcriptTitle: String? = null,
    val terminalTitle: String? = null,
    val snapshotTitle: String? = null,
    val wake: WakeSignal? = null,
    val settledReason: String? = null,
    val spaceFolder: String? = null,
    val spaceName: String? = null,
    val tabName: String? = null,
    val terminalCount: Int = 0,
    val handoffTarget: String? = null,
    val handoffProgress: Int? = null,
) {
    val needsYou get() = attention.needsYou && shelf != Shelf.Settled && shelf != Shelf.Archived
}

data class Project(
    val key: String,
    val name: String,
    val folder: String,
    val color: Long?,
    val coreId: String,
    val connId: String? = null,
    val peerAlias: String? = null,
    val machineName: String = "",
    val isScratch: Boolean = false,
    val registered: Boolean = true,
    val customName: Boolean = false,
    val customColor: Boolean = false,
    val faviconPath: String? = null,
    val icon: String? = null,
    val updatedAt: Long = 0,
)


data class PaneRef(val paneId: String, val terminal: String)

data class TabLayout(
    val spaceId: String,
    val spaceName: String,
    val spaceFolder: String?,
    val tabId: String,
    val tabName: String,
    val panes: List<PaneRef>,
)

/** herdr-core terminal record (subset). */
data class TermRecord(
    val address: String,
    val title: String?,
    val status: String?,
    val state: String,
    val cols: Int,
    val rows: Int,
    val foreground: String?,
    val labels: Map<String, String>,
    val cwd: String? = null,
    val agentTitle: String? = null,
)

fun parseColor(hex: String?): Long? {
    val h = hex?.removePrefix("#") ?: return null
    if (h.length != 6) return null
    return h.toLongOrNull(16)?.let { 0xff000000L or it }
}

/** Walk a herdr-app doc into tab layouts. */
fun parseHerdrAppDoc(doc: JsonElement?): Map<String, TabLayout> {
    val out = LinkedHashMap<String, TabLayout>()
    for (sp in doc["spaces"].arr().orEmpty()) {
        val spaceId = sp["id"].str() ?: continue
        for (tab in sp["tabs"].arr().orEmpty()) {
            val tabId = tab["id"].str() ?: continue
            val panes = ArrayList<PaneRef>()
            fun walk(n: JsonElement?) {
                if (n == null) return
                val term = n["content"]["terminal"].str()
                if (term != null) panes += PaneRef(n["id"].str() ?: "", term)
                n["children"].arr()?.forEach { walk(it) }
            }
            walk(tab["root"])
            out[tabId] = TabLayout(
                spaceId = spaceId,
                spaceName = sp["name"].str() ?: "",
                spaceFolder = sp["folder"].str(),
                tabId = tabId,
                tabName = tab["name"].str() ?: "",
                panes = panes,
            )
        }
    }
    return out
}

fun parseTermRecord(t: JsonElement?): TermRecord? {
    val addr = t["address"].str() ?: return null
    val labels = t["labels"].obj()?.mapNotNull { (k, v) -> v.str()?.let { k to it } }?.toMap().orEmpty()
    return TermRecord(
        address = addr,
        title = t["title"].str(),
        status = t["status"].str() ?: t["status"]["status"].str(),
        state = t["state"].str() ?: "live",
        cols = t["cols"].long()?.toInt() ?: 80,
        rows = t["rows"].long()?.toInt() ?: 24,
        foreground = t["foreground"]["name"].str(),
        labels = labels,
        cwd = t["cwd"].str(),
        agentTitle = t["agent_title"].str() ?: t["report"]["title"].str(),
    )
}

fun parseSession(
    s: JsonObject,
    coreId: String,
    peerAlias: String?,
    connId: String,
    machineName: String,
): Session? {
    val tabId = s["id"].str() ?: return null
    val snap = s["snapshot"]
    val pa = s["primaryAttention"].obj()
    val own = s["ownActivity"].str() ?: "idle"
    val childRollup = s["children"]
    val guards = s["guards"]
    val children = childRollup["items"].arr().orEmpty().mapNotNull { c ->
        val a = c["address"].str() ?: return@mapNotNull null
        ChildAgent(a, c["name"].str(), c["agent"].str(), c["status"].str() ?: c["termState"].str(), c["isDetached"].bool() == true)
    }
    val activity = s["effectiveActivity"].str() ?: own
    val unloaded = s["residency"].str() == "unloaded"
    val liveAgent = s["liveAgent"].str()
    val lastAgent = s["lastKnownAgent"].str()
    val snapshotAgent = snap["agent"].str()
    val lastTurn = s["lastTurn"].long() ?: 0
    val seenTurn = s["seenTurn"].long() ?: 0
    return Session(
        key = "$coreId/$tabId",
        tabId = tabId,
        spaceId = s["spaceId"].str()?.takeIf(String::isNotBlank),
        coreId = coreId,
        peerAlias = peerAlias,
        connId = connId,
        machineName = machineName,
        title = s["title"].str()?.takeIf { it.isNotBlank() } ?: snap["title"].str() ?: "Untitled",
        agent = if (unloaded) snapshotAgent ?: lastAgent ?: liveAgent else
            liveAgent?.takeUnless { it == "shell" } ?: lastAgent ?: snapshotAgent ?: liveAgent,
        cwd = snap["cwd"].str(),
        branch = snap["branch"].str(),
        shelf = Shelf.of(s["shelf"].str()),
        unloaded = unloaded,
        working = s["isWorkingEffective"].bool() == true,
        activity = activity,
        attention = Attention.of(pa["kind"].str()),
        unread = s["unread"].bool() == true,
        lastTurn = lastTurn,
        seenTurn = seenTurn,
        updatedAt = s["updatedAt"].long() ?: 0,
        lastActivityAt = s["lastActivityAt"].long() ?: 0,
        snoozedUntil = s["snoozedUntil"].long() ?: s["snoozeUntil"].long(),
        pinnedAt = s["pinnedAt"].long(),
        children = children,
        childrenWorking = childRollup["working"].long()?.toInt() ?: 0,
        childrenAttention = childRollup["attention"].long()?.toInt() ?: 0,
        settleNeedsConfirm = guards["settleNeedsCascadeConfirm"].bool() == true,
        raw = s,
        createdAt = s["createdAt"].long() ?: 0,
        settledAt = s["settledAt"].long(),
        archivedAt = s["archivedAt"].long(),
        primaryAttention = pa?.get("kind").str()?.let { kind ->
            PrimaryAttention(
                kind,
                pa["urgencyRank"].long()?.toInt() ?: 0,
                pa["elevatesInActive"].bool() == true,
                pa["sinceMs"].long(),
                pa["source"].str(),
                pa["childAddress"].str(),
            )
        },
        ownActivity = own,
        workingSince = s["workingSince"].long() ?: s["awaitingChildrenSince"].long(),
        workingLeftAt = s["workingLeftAt"].long(),
        awaitingChildrenSince = s["awaitingChildrenSince"].long(),
        childrenTotal = childRollup["total"].long()?.toInt() ?: children.size,
        childrenFailed = childRollup["failed"].long()?.toInt() ?: 0,
        recentChildFailure = !s["recentFailedChildren"].arr().isNullOrEmpty(),
        canArchive = guards["canArchive"].bool() != false,
        archiveBlockedReason = guards["archiveBlockedReason"].str(),
        activeChildCount = guards["activeChildCount"].long()?.toInt() ?: 0,
        trackedPrs = s["trackedPrs"].arr()?.mapNotNull { it.obj()?.let(::parsePullRequest) },
        isScratch = s["isScratch"].bool() == true || snap["isScratch"].bool() == true,
        titleSource = s["titleSource"].str(),
        transcriptTitle = s["jsonlTitle"].str(),
        snapshotTitle = snap["title"].str(),
        wake = s["wake"]["seq"].long()?.let { WakeSignal(it, s["wake"]["origin"]["kind"].str(), s["wake"]["wokeAtMs"].long()) },
        settledReason = s["settledReason"].str(),
        handoffTarget = s["handoffLineage"]["toMachine"].str(),
    )
}
