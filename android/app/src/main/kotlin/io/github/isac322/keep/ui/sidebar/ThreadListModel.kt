package io.github.isac322.keep.ui.sidebar

import io.github.isac322.keep.data.Attention
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Shelf

internal enum class ThreadGroup { NeedsYou, Working, EverythingElse }

internal enum class ThreadMark(val group: ThreadGroup = ThreadGroup.EverythingElse) {
    Approval(ThreadGroup.NeedsYou), Input(ThreadGroup.NeedsYou), Plan(ThreadGroup.NeedsYou),
    Failed(ThreadGroup.NeedsYou), Helper(ThreadGroup.NeedsYou), Woke(ThreadGroup.NeedsYou),
    Working(ThreadGroup.Working), ChildWorking(ThreadGroup.Working), Handoff(ThreadGroup.Working),
    Dormant, Done, Idle;

    val needsYou get() = group == ThreadGroup.NeedsYou
}

internal fun threadMark(s: Session): ThreadMark {
    if (s.shelf == Shelf.Snoozed || s.shelf == Shelf.Settled || s.shelf == Shelf.Archived || s.unloaded) {
        return ThreadMark.Dormant
    }
    return when {
        s.attention == Attention.Approval && s.primaryAttention?.source != "child" -> ThreadMark.Approval
        s.attention == Attention.Input && s.primaryAttention?.source != "child" -> ThreadMark.Input
        s.attention == Attention.PlanReady -> ThreadMark.Plan
        s.attention == Attention.Failed || s.childrenFailed > 0 || s.recentChildFailure -> ThreadMark.Failed
        s.childrenAttention > 0 || s.attention == Attention.Approval || s.attention == Attention.Input -> ThreadMark.Helper
        s.attention == Attention.Woke -> ThreadMark.Woke
        s.handoffProgress != null -> ThreadMark.Handoff
        s.ownActivity == "working" || (s.working && s.childrenWorking == 0) -> ThreadMark.Working
        s.childrenWorking > 0 -> ThreadMark.ChildWorking
        s.unread || s.activity == "completed" -> ThreadMark.Done
        else -> ThreadMark.Idle
    }
}

internal fun orderThreads(sessions: List<Session>, byCreated: Boolean): List<Session> = sessions.asSequence()
    .filter { it.shelf != Shelf.Archived }
    .sortedWith(compareBy<Session> { threadMark(it).group }
        .thenByDescending { it.shelf == Shelf.Pinned }
        .thenByDescending { if (byCreated) it.createdAt else it.lastActivityAt })
    .toList()

internal fun shortName(title: String): String {
    val name = title.trimStart()
    if (name.isEmpty()) return name
    val count = if (Character.UnicodeScript.of(name.codePointAt(0)) == Character.UnicodeScript.HANGUL) 2 else 4
    return name.substring(0, name.offsetByCodePoints(0, minOf(count, name.codePointCount(0, name.length))))
}

internal const val RailPopoverMs = 80L
internal const val ListHoldMs = 420L
internal const val RailWidthDp = 68
internal const val DockWidthDp = 200
internal const val OverlayMaxDp = 280
internal const val WideMinDp = 600

internal fun overlayWidth(width: Float): Float = width.coerceIn(240f, OverlayMaxDp.toFloat())

internal enum class RailPress { Waiting, Popover, Open, Actions, Cancelled }

internal class RailPressGesture {
    var state = RailPress.Waiting
        private set

    fun update(elapsedMs: Long, inside: Boolean, released: Boolean): RailPress {
        if (state == RailPress.Open || state == RailPress.Actions || state == RailPress.Cancelled) return state
        state = when {
            !inside -> RailPress.Cancelled
            elapsedMs >= ListHoldMs -> RailPress.Actions
            released -> RailPress.Open
            elapsedMs >= RailPopoverMs -> RailPress.Popover
            else -> RailPress.Waiting
        }
        return state
    }
}
