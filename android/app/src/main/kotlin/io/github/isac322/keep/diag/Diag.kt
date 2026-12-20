package io.github.isac322.keep.diag

import java.util.concurrent.atomic.AtomicLong

/**
 * Temporary diagnostics for the emulator and field QA round. Records UI timing and gesture
 * outcomes only: never terminal content, typed text, hostnames, or keys.
 * Remove this package and every `Diag.event` call once the round is closed.
 */
object Diag {
    /** Records one event. Values must be numbers, booleans, or short enum-like strings. */
    fun event(name: String, vararg fields: Pair<String, Any?>) {
        DiagSink.record(name, fields)
    }

    private val attachIds = AtomicLong(System.currentTimeMillis() * 1_000L)

    internal fun terminalAttach(startedAt: Long = System.nanoTime()): TerminalAttachTrace =
        TerminalAttachTrace(attachIds.incrementAndGet(), startedAt)
}

internal enum class TerminalAttachStage(val event: String) {
    Init("term.attach.init"),
    Grid("term.attach.grid"),
    MachineReady("term.attach.machine_ready"),
    Request("term.attach.request"),
    Reply("term.attach.reply"),
    FirstFrame("term.attach.first_frame"),
    InitialSnapshot("term.attach.initial_snapshot"),
    Usable("term.attach.usable"),
    Preview("term.attach.preview"),
    Failed("term.attach.failed"),
}

internal class TerminalAttachTrace(private val id: Long, private val startedAt: Long) {
    fun mark(stage: TerminalAttachStage) {
        Diag.event(stage.event, "attempt" to id, "elapsedMs" to (System.nanoTime() - startedAt) / 1_000_000.0)
    }
}
