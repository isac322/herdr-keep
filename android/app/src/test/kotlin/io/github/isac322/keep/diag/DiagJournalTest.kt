package io.github.isac322.keep.diag

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DiagJournalTest {
    @get:Rule val folder = TemporaryFolder()

    @Test
    fun unconfirmedBatchSurvivesRestartAndConfirmedOffsetSurvivesRotation() {
        val dir = folder.newFolder()
        val journal = DiagJournal(dir)
        val line = diagLine(0, "event", "0.6.0", "device:344x780dp",
            Array(15) { "f$it" to "🪿".repeat(64) })
        journal.append(ArrayDeque(List(12) { line }))
        val first = checkNotNull(journal.next())
        val reopened = DiagJournal(dir)
        assertEquals(first, reopened.next())
        reopened.confirm(first.end)

        val additionalLines = 270
        reopened.append(ArrayDeque(List(additionalLines) { line }))
        File(dir, "current.jsonl").appendText("partial write")
        val recovered = DiagJournal(dir)
        val next = checkNotNull(recovered.next())
        assertTrue(next.end.offset > first.end.offset)
        var bytes = 0L
        var last = first.end
        while (true) {
            val upload = recovered.next() ?: break
            bytes += upload.end.offset - (if (upload.end.generation == last.generation) last.offset else 0)
            recovered.confirm(upload.end)
            last = upload.end
        }
        assertEquals((12L + additionalLines) * line.size - first.end.offset, bytes)
        assertTrue(last.generation > first.end.generation)
        assertNull(DiagJournal(dir).next())
    }
}
