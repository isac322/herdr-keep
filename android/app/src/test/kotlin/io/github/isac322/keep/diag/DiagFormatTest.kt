package io.github.isac322.keep.diag

import java.time.Instant
import java.util.Base64
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DiagFormatTest {
    private val at = Instant.parse("2026-12-16T23:59:59Z").toEpochMilli()
    private val installId = "abcd1234"

    @Test
    fun recordEscapesStringsAndKeepsTypedMetadata() {
        val text = "'\n" + "🪿".repeat(63)
        val encoded = diagLine(at, "sidebar.resize", "0.6.0", "emulator:344x780dp", arrayOf(
            "widthDp" to 173.5,
            "open" to true,
            "source" to text,
            "t" to 0,
            "n" to "spoofed",
            "v" to "spoofed",
            "dev" to "spoofed",
            "invalid" to Double.NaN,
            "unknown" to listOf("value"),
        )).decodeToString()
        assertEquals(1, encoded.count { it == '\n' })
        assertTrue(encoded.endsWith('\n'))
        val record = Json.parseToJsonElement(encoded).jsonObject
        assertEquals(JsonPrimitive(at), record["t"])
        assertEquals(JsonPrimitive("sidebar.resize"), record["n"])
        assertEquals(JsonPrimitive("0.6.0"), record["v"])
        assertEquals(JsonPrimitive("emulator:344x780dp"), record["dev"])
        assertEquals(JsonPrimitive(173.5), record["widthDp"])
        assertEquals(JsonPrimitive(true), record["open"])
        assertEquals(JsonPrimitive("'\n" + "🪿".repeat(62)), record["source"])
        assertFalse(record.containsKey("invalid"))
        assertFalse(record.containsKey("unknown"))
    }

    @Test
    fun commandsSplitOnByteAndRecordLimitsWithoutLosingUtf8() {
        val largeLine = diagLine(at, "app.crash", "0.6.0", "device:344x780dp",
            Array(15) { "f$it" to "🪿".repeat(64) })
        val largeInput = List(20) { largeLine }.joinToBytes()
        var offset = 0
        var commands = 0
        while (offset < largeInput.size) {
            val batch = checkNotNull(diagBatch(installId, largeInput.copyOfRange(offset, largeInput.size)))
            assertTrue(batch.command.encodeToByteArray().size <= 32_000)
            assertTrue(batch.command.endsWith("/$installId-20261216.jsonl"))
            assertEquals(0, batch.bytes % largeLine.size)
            assertArrayEquals(largeInput.copyOfRange(offset, offset + batch.bytes), decode(batch))
            offset += batch.bytes
            commands++
        }
        assertTrue(commands > 1)

        val smallLine = diagLine(at, "event", "0.6.0", "device:344x780dp", emptyArray())
        val batch = checkNotNull(diagBatch(installId, List(201) { smallLine }.joinToBytes()))
        assertEquals(200 * smallLine.size, batch.bytes)
    }

    @Test
    fun commandsSeparateUtcDaysAndIgnoreIncompleteTails() {
        val today = diagLine(at, "event", "0.6.0", "device:344x780dp", emptyArray())
        val tomorrow = diagLine(at + 1000, "event", "0.6.0", "device:344x780dp", emptyArray())
        val partial = tomorrow.copyOf(tomorrow.size - 1)
        val batch = checkNotNull(diagBatch(installId, today + tomorrow + partial))
        assertTrue(batch.command.endsWith("/$installId-20261216.jsonl"))
        assertArrayEquals(today, decode(batch))
        val afterMidnight = checkNotNull(diagBatch(installId, tomorrow + partial))
        assertTrue(afterMidnight.command.endsWith("/$installId-20261217.jsonl"))
        assertArrayEquals(tomorrow, decode(afterMidnight))
        assertNull(diagBatch(installId, partial))
    }

    private fun decode(batch: DiagBatch): ByteArray =
        Base64.getDecoder().decode(batch.command.substringAfter("printf %s '").substringBefore('\''))

    private fun List<ByteArray>.joinToBytes(): ByteArray {
        val joined = ByteArray(sumOf { it.size })
        var offset = 0
        for (line in this) {
            line.copyInto(joined, offset)
            offset += line.size
        }
        return joined
    }
}
