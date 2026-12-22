package io.github.isac322.keep.term

/**
 * The edit that turns what the PTY already received into what the live field shows now:
 * delete [backspaces] code points from the end, then type [inserted].
 *
 * The PTY only has a cursor at the end of the line, so any change is expressed as
 * "back up to the common prefix, retype the rest". IME composition (Hangul jamo, word
 * suggestions) arrives as ordinary replacements of the trailing text.
 */
internal data class LiveEdit(val backspaces: Int, val inserted: String) {
    companion object {
        fun between(sent: String, shown: String): LiveEdit {
            var prefix = 0
            val limit = minOf(sent.length, shown.length)
            while (prefix < limit && sent[prefix] == shown[prefix]) prefix++
            // Never split a surrogate pair: both strings share the high surrogate up to here.
            if (prefix > 0 && Character.isHighSurrogate(sent[prefix - 1])) prefix--
            return LiveEdit(sent.codePointCount(prefix, sent.length), shown.substring(prefix))
        }
    }
}
