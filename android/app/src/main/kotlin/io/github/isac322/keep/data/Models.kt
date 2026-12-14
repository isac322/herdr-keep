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
) {
    val needsYou get() = attention.needsYou && shelf != Shelf.Settled && shelf != Shelf.Archived
}

data class Project(
    val key: String,
    val name: String,
    val folder: String,
    val color: Long?,
    val coreId: String,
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
)

fun parseColor(hex: String?): Long? {
    val h = hex?.removePrefix("#") ?: return null
    if (h.length != 6) return null
    return h.toLongOrNull(16)?.let { 0xff000000L or it }
}

/** Walk a herdr-app doc into tab layouts. */
fun parseHerdrAppDoc(doc: JsonElement?): Map<String, TabLayout> {
    val out = HashMap<String, TabLayout>()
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
    val pa = s["primaryAttention"]
    val children = s["children"]["items"].arr().orEmpty().mapNotNull { c ->
        val a = c["address"].str() ?: return@mapNotNull null
        ChildAgent(a, c["name"].str(), c["agent"].str(), c["status"].str() ?: c["termState"].str(), c["isDetached"].bool() == true)
    }
    val activity = s["effectiveActivity"].str() ?: s["ownActivity"].str() ?: "idle"
    val lastTurn = s["lastTurn"].long() ?: 0
    val seenTurn = s["seenTurn"].long() ?: 0
    return Session(
        key = "$coreId/$tabId",
        tabId = tabId,
        spaceId = s["spaceId"].str(),
        coreId = coreId,
        peerAlias = peerAlias,
        connId = connId,
        machineName = machineName,
        title = s["title"].str()?.takeIf { it.isNotBlank() } ?: snap["title"].str() ?: "Untitled",
        agent = s["liveAgent"].str() ?: s["lastKnownAgent"].str() ?: snap["agent"].str(),
        cwd = snap["cwd"].str(),
        branch = snap["branch"].str(),
        shelf = Shelf.of(s["shelf"].str()),
        unloaded = s["residency"].str() == "unloaded",
        working = s["isWorkingEffective"].bool() == true,
        activity = activity,
        attention = Attention.of(pa["kind"].str()),
        unread = s["unread"].bool() == true,
        lastTurn = lastTurn,
        seenTurn = seenTurn,
        updatedAt = s["updatedAt"].long() ?: 0,
        lastActivityAt = s["lastActivityAt"].long() ?: s["updatedAt"].long() ?: 0,
        snoozedUntil = s["snoozedUntil"].long() ?: s["snoozeUntil"].long(),
        pinnedAt = s["pinnedAt"].long(),
        children = children,
        childrenWorking = s["children"]["working"].long()?.toInt() ?: 0,
        childrenAttention = s["children"]["attention"].long()?.toInt() ?: 0,
        settleNeedsConfirm = s["guards"]["settleNeedsCascadeConfirm"].bool() == true,
        raw = s,
    )
}
