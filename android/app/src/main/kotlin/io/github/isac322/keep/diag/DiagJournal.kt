package io.github.isac322.keep.diag

import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.util.UUID

private const val SEGMENT_BYTES = 1024L * 1024
private val ROTATED_FILE = Regex("previous-([0-9]+)\\.jsonl")
private val INSTALL_ID = Regex("[0-9a-f]{8}")

/** The caller serializes journal operations; no journal lock is held across SSH. */
internal class DiagJournal(private val dir: File) {
    private val current = File(dir, "current.jsonl")
    private val checkpoint = File(dir, "sent.offset")
    private var previous: Segment? = null
    private var generation = 0L
    private var sent = Position(0, 0)
    private var length = 0L
    private val installId: String

    init {
        Files.createDirectories(dir.toPath())
        val idFile = File(dir, "install-id")
        installId = idFile.takeIf(File::exists)?.readText()?.takeIf(INSTALL_ID::matches)
            ?: UUID.randomUUID().toString().take(8).also { idFile.replaceAtomically(it) }
        val rotated = dir.listFiles().orEmpty().mapNotNull { file ->
            ROTATED_FILE.matchEntire(file.name)?.groupValues?.get(1)?.toLongOrNull()?.let { Segment(it, file) }
        }
        previous = rotated.maxByOrNull(Segment::generation)
        generation = previous?.let { it.generation + 1 } ?: 0
        for (segment in rotated) if (segment != previous) Files.deleteIfExists(segment.file.toPath())
        length = repairTail()
        if (checkpoint.exists()) {
            val parts = checkpoint.readText().split(' ', limit = 2)
            val savedGeneration = parts.getOrNull(0)?.toLongOrNull()
            val savedOffset = parts.getOrNull(1)?.toLongOrNull()
            if (savedGeneration != null && savedGeneration in 0..generation && savedOffset != null && savedOffset >= 0) {
                sent = Position(savedGeneration, savedOffset)
            }
        }
    }

    fun append(records: ArrayDeque<ByteArray>, sync: Boolean = false) {
        while (records.isNotEmpty()) {
            if (length + records.first().size > SEGMENT_BYTES) rotate()
            RandomAccessFile(current, "rw").use { file ->
                // Discard a partial record left by a failed write.
                if (file.length() != length) file.setLength(length)
                file.seek(length)
                while (records.isNotEmpty() && length + records.first().size <= SEGMENT_BYTES) {
                    val line = records.first()
                    file.write(line)
                    length += line.size
                    records.removeFirst()
                }
                if (sync) file.fd.sync()
            }
        }
    }

    fun next(): Upload? {
        val older = previous
        if (older != null && sent.generation <= older.generation) {
            val start = if (sent.generation == older.generation) sent.offset else 0
            read(older.file, older.generation, start, older.file.length())?.let { return it }
        }
        return read(current, generation, if (sent.generation == generation) sent.offset else 0, length)
    }

    fun confirm(end: Position) {
        sent = end
        checkpoint.replaceAtomically("${end.generation} ${end.offset}")
    }

    private fun read(file: File, generation: Long, start: Long, end: Long): Upload? {
        if (start >= end) return null
        val bytes = ByteArray(minOf(end - start, DIAG_PAYLOAD_BYTES.toLong()).toInt())
        RandomAccessFile(file, "r").use { it.seek(start); it.readFully(bytes) }
        val batch = diagBatch(installId, bytes) ?: return null
        return Upload(batch.command, Position(generation, start + batch.bytes))
    }

    private fun rotate() {
        RandomAccessFile(current, "rw").use { if (it.length() != length) it.setLength(length) }
        val file = File(dir, "previous-$generation.jsonl")
        Files.move(current.toPath(), file.toPath(), ATOMIC_MOVE)
        val obsolete = previous
        previous = Segment(generation++, file)
        length = 0
        if (obsolete != null) Files.deleteIfExists(obsolete.file.toPath())
    }

    private fun repairTail(): Long {
        if (!current.exists()) return 0
        return RandomAccessFile(current, "rw").use { file ->
            var end = file.length()
            while (end > 0) {
                file.seek(end - 1)
                if (file.read() == '\n'.code) break
                end--
            }
            if (end != file.length()) file.setLength(end)
            end
        }
    }

    internal data class Position(val generation: Long, val offset: Long)
    internal data class Upload(val command: String, val end: Position)
    private data class Segment(val generation: Long, val file: File)
}

private fun File.replaceAtomically(value: String) {
    val temp = File(parentFile, "$name.tmp")
    FileOutputStream(temp).use { output ->
        output.write(value.encodeToByteArray())
        output.fd.sync()
    }
    Files.move(temp.toPath(), toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
}
