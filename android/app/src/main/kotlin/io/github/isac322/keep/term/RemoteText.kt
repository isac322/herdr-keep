package io.github.isac322.keep.term

import io.github.isac322.keep.core.TermRun
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.IDN

private const val MAX_PATH = 4096

/** A path from another machine that is safe to type into a terminal: one bounded line of printable text. */
internal fun isPlainPath(path: String): Boolean =
    path.isNotBlank() && path.length <= MAX_PATH && path.none {
        it.isISOControl() || it.category == CharCategory.LINE_SEPARATOR || it.category == CharCategory.PARAGRAPH_SEPARATOR
    }

/** All bytes, or null as soon as there are more than `limit`. */
internal fun InputStream.readUpTo(limit: Int): ByteArray? {
    val out = ByteArrayOutputStream()
    val buffer = ByteArray(64 * 1024)
    while (true) {
        val n = read(buffer, 0, minOf(buffer.size, limit + 1 - out.size()))
        if (n < 0) return out.toByteArray()
        out.write(buffer, 0, n)
        if (out.size() > limit) return null
    }
}

// Common file names in link text ("README.md", "main.rs") are not hosts, though some of these are also TLDs.
private val fileExtensions = setOf("c", "cc", "cpp", "css", "go", "h", "html", "java", "jpg", "js", "json", "kt", "lock",
    "log", "md", "mjs", "pdf", "php", "pl", "png", "py", "rb", "rs", "sh", "svg", "swift", "toml", "ts", "tsx", "txt",
    "xml", "yaml", "yml", "zip")
private val hostName = Regex("""(?:[\p{L}\p{N}_-]+\.)+(?:\p{L}{2,}|xn--[a-z0-9-]+)|(?:\d{1,3}\.){3}\d{1,3}|localhost|\[[0-9a-f:.]+\]""",
    RegexOption.IGNORE_CASE)
private val wordBreak = Regex("""[\s\p{Z}<>()"',|]+""")
private val authorityEnd = Regex("""[/?#\\]""")
private val port = Regex(""":\d*$""")

/** What the user sees of a run: concealed text, by attribute or by color, is only a gap. */
internal fun visibleText(run: TermRun): String =
    if (run.flags.toInt() and 32 != 0 || run.fg == run.bg) " ".repeat(run.text.length) else run.text

internal fun asciiHost(host: String): String {
    val name = host.lowercase().trimEnd('.')
    return runCatching { IDN.toASCII(name, IDN.ALLOW_UNASSIGNED).lowercase() }.getOrDefault(name)
}

/** Whether link text shows a URL or host name that isn't where the link goes. Other text, like "PR #12", is fine. */
internal fun labelNamesAnotherHost(label: String, targetHost: String): Boolean {
    val target = asciiHost(targetHost)
    val visible = label.filterNot { it.category == CharCategory.FORMAT }
    return visible.split(wordBreak).any { word ->
        val scheme = word.indexOf("://")
        val authority = word.substring(if (scheme < 0) 0 else scheme + 3).split(authorityEnd, 2)[0]
        // "https://bank.example@evil.example" reads as the first host.
        if ('@' in authority) return@any scheme >= 0
        val host = authority.replace(port, "").trimEnd('.', ':', ';', '!')
        when {
            !hostName.matches(host) -> false
            scheme < 0 && authority == word && host.substringAfterLast('.').lowercase() in fileExtensions -> false
            else -> {
                val shown = asciiHost(host).removePrefix("www.")
                shown != target.removePrefix("www.") && !target.endsWith(".$shown")
            }
        }
    }
}
