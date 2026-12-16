package io.github.isac322.keep.diag

import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Base64
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal const val DIAG_BATCH_SIZE = 200
private const val MAX_COMMAND_BYTES = 32_000
private const val REMOTE_DIR = "~/.local/state/keep-android/diag"
private const val COMMAND_PREFIX = "umask 077; mkdir -p $REMOTE_DIR && printf %s '"
private const val COMMAND_SUFFIX = "' | base64 -d >> $REMOTE_DIR/"
private const val FILE_NAME_LENGTH = 8 + 1 + 8 + 6 // install ID, dash, date, and .jsonl
internal const val DIAG_PAYLOAD_BYTES =
    (MAX_COMMAND_BYTES - COMMAND_PREFIX.length - COMMAND_SUFFIX.length - FILE_NAME_LENGTH) / 4 * 3
private val RESERVED_FIELDS = setOf("t", "n", "v", "dev")
private val DAY_FORMAT = DateTimeFormatter.BASIC_ISO_DATE

internal fun diagLine(
    atMs: Long,
    name: String,
    version: String,
    device: String,
    fields: Array<out Pair<String, Any?>>,
): ByteArray {
    val json = buildJsonObject {
        put("t", atMs)
        put("n", name)
        for ((key, value) in fields) {
            if (key in RESERVED_FIELDS) continue
            val primitive = when (value) {
                is String -> JsonPrimitive(value.takeCodePoints(64))
                is Boolean -> JsonPrimitive(value)
                is Float -> if (value.isFinite()) JsonPrimitive(value) else continue
                is Double -> if (value.isFinite()) JsonPrimitive(value) else continue
                is Number -> JsonPrimitive(value)
                else -> continue
            }
            put(key, primitive)
        }
        put("v", version)
        put("dev", device)
    }
    return "$json\n".encodeToByteArray()
}

private fun String.takeCodePoints(limit: Int): String {
    if (length <= limit) return this
    return substring(0, offsetByCodePoints(0, minOf(limit, codePointCount(0, length))))
}

internal data class DiagBatch(val command: String, val bytes: Int)

/** One command for the first complete lines that fit, all from the same UTC day. */
internal fun diagBatch(installId: String, input: ByteArray): DiagBatch? {
    var end = 0
    var lines = 0
    var day: Long? = null
    for (i in 0 until minOf(input.size, DIAG_PAYLOAD_BYTES)) {
        if (input[i] != '\n'.code.toByte()) continue
        val nextDay = recordDay(input, end, i) ?: break
        if (day != null && day != nextDay) break
        day = nextDay
        end = i + 1
        if (++lines == DIAG_BATCH_SIZE) break
    }
    val date = day?.let { Instant.ofEpochSecond(it * 86_400).atOffset(ZoneOffset.UTC).toLocalDate().format(DAY_FORMAT) }
        ?: return null
    val payload = Base64.getEncoder().encodeToString(if (end == input.size) input else input.copyOf(end))
    return DiagBatch("$COMMAND_PREFIX$payload$COMMAND_SUFFIX$installId-$date.jsonl", end)
}

private fun recordDay(bytes: ByteArray, start: Int, end: Int): Long? {
    // diagLine always writes the epoch timestamp first.
    val digits = start + 5 // {"t":
    var comma = digits
    while (comma < end && bytes[comma] != ','.code.toByte()) comma++
    if (comma >= end) return null
    val epochMs = bytes.decodeToString(digits, comma).toLongOrNull() ?: return null
    return Math.floorDiv(epochMs, 86_400_000)
}
