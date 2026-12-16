package io.github.isac322.keep.diag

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
}
