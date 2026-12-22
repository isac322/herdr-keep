package io.github.isac322.keep.term

import io.github.isac322.keep.core.TermRun
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteTextTest {
    @Test
    fun onlyOneBoundedPrintableLineIsAPath() {
        for (ok in listOf("/tmp/phone-1.png", "/home/me/My Files/사진 1.jpg", "C:\\Users\\me\\a.png")) assertTrue(ok, isPlainPath(ok))
        for (bad in listOf("", "  ", "/tmp/a\nrm -rf x", "/tmp/a\r", "/tmp/\u001b[201~x", "/tmp/a\u0003", "/tmp/a\u009b", "/tmp/a\u2028b",
            "/" + "a".repeat(4096))) {
            assertFalse(bad, isPlainPath(bad))
        }
    }

    @Test
    fun readStopsJustPastTheLimit() {
        val bytes = ByteArray(100) { it.toByte() }
        assertArrayEquals(bytes, bytes.inputStream().readUpTo(100))
        val rest = bytes.inputStream()
        assertNull(rest.readUpTo(60))
        assertTrue(rest.available() == 39)
    }

    @Test
    fun labelsThatNameTheTargetOrNoHostOpenDirectly() {
        for (label in listOf("PR #151", "https://github.com/a/b", "github.com/a/b", "www.github.com", "GitHub.com.", "README.md",
            "v1.2.3", "docs", "(https://github.com:443/a)", "see src/main.rs", "me@bank.example")) {
            assertFalse(label, labelNamesAnotherHost(label, "github.com"))
        }
        assertFalse(labelNamesAnotherHost("github.com", "gist.github.com"))
        assertFalse(labelNamesAnotherHost("bücher.example", "xn--bcher-kva.example"))
    }

    @Test
    fun concealedTextCannotDisguiseTheVisibleHost() {
        fun run(text: String, fg: UInt = 0xffffffffu, flags: Int = 64) = TermRun(col = 0u, width = text.length.toUShort(),
            text = text, fg = fg, bg = 0xff000000u, flags = flags.toUByte(), uri = "https://evil.example")
        for (hidden in listOf(run("/", flags = 64 or 32), run("/", fg = 0xff000000u))) {
            assertTrue(labelNamesAnotherHost(listOf(hidden, run("bank.example")).joinToString("", transform = ::visibleText), "evil.example"))
        }
    }

    // Guards: I8
    @Test
    fun labelsThatNameAnotherHostAreCaught() {
        for (label in listOf("https://bank.example/login", "bank.example", "Go to bank.example now", "www.bank.example/", "bank\u200b.example",
            "https://evil.example@bank.example", "HTTP://BANK.EXAMPLE", "192.168.0.1", "localhost:3000", "https://README.md",
            "еvil.example")) {
            assertTrue(label, labelNamesAnotherHost(label, "evil.example"))
        }
        assertTrue(labelNamesAnotherHost("x\u3000bank.example", "evil.example"))
        assertTrue(labelNamesAnotherHost("gist.github.com", "github.com"))
        assertTrue(labelNamesAnotherHost("github.com", "notgithub.com"))
    }
}
