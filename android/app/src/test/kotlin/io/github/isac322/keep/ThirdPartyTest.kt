package io.github.isac322.keep

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.isac322.keep.data.arr
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.str
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The phone talks only to the user's own machines, over SSH. A failure here means that a library or an
 * address needs the owner's approval first (.agents/rules/android-invariants.md, 12).
 */
@RunWith(AndroidJUnit4::class)
class ThirdPartyTest {
    /** Publishers of the libraries in the APK, transitive ones included. */
    private val publishers = listOf(
        "androidx.", "org.jetbrains.", "org.jetbrains:", "io.coil-kt.coil3:", "com.squareup.okio:", "net.java.dev.jna:", "org.jspecify:",
        "com.google.guava:listenablefuture", "com.google.accompanist:", "com.caverock:androidsvg",
    )

    /** Crates that report usage or crashes, or that could reach a web service. */
    private val unwantedCrates = Regex(
        "sentry.*|opentelemetry.*|.*analytics.*|.*telemetry.*|posthog.*|bugsnag.*|datadog.*|minidump.*|crash-handler|" +
            "hyper|reqwest|ureq|isahc|curl|surf|attohttpc|minreq|awc|h2|quinn|tungstenite|tokio-tungstenite|rustls|native-tls|openssl",
    )

    // XML namespaces, and names that are reserved for examples and never resolve (RFC 2606).
    private val harmlessHost = Regex("schemas\\.android\\.com|(.*\\.)?(test|example|invalid|localhost)|(.*\\.)?example\\.(com|org|net)")

    // Guards: I12
    @Test
    fun everyAppLibraryIsFromAKnownPublisher() {
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        val export = app.resources.openRawResource(R.raw.aboutlibraries).bufferedReader().use { it.readText() }
        val libraries = json.parseToJsonElement(export)["libraries"].arr()!!.map { it["uniqueId"].str()!! }
        assertTrue("$libraries", "androidx.core:core-ktx" in libraries)
        assertEquals(emptyList<String>(), libraries.filter { id -> publishers.none(id::startsWith) })
    }

    // Guards: I12
    @Test
    fun theCoreHasNoTelemetryOrWebClientCrate() {
        val crates = Regex("(?m)^name = \"(.+)\"$").findAll(File("../core/Cargo.lock").readText()).map { it.groupValues[1] }.toList()
        assertTrue("$crates", "russh" in crates)
        assertEquals(emptyList<String>(), crates.filter(unwantedCrates::matches))
    }

    // Guards: I12
    @Test
    fun noSourceNamesAnExternalHost() {
        val url = Regex("(?:https?|wss?)://([a-zA-Z0-9.-]*[a-zA-Z0-9])")
        val quoted = Regex("\"([a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:com|net|org|io|dev|app|ai|cloud|co|me|sh))(?::\\d+)?(?:/[^\"]*)?\"")
        val sources = listOf(File("src/main"), File("../core/src")).flatMap { root ->
            root.walk().filter { it.extension in setOf("kt", "xml", "rs") }
        }
        assertTrue("$sources", sources.any { it.name == "ssh.rs" } && sources.any { it.name == "Hub.kt" })
        val hosts = sources.flatMap { file ->
            // Rust unit tests sit at the end of their file.
            val code = file.readText().substringBefore("#[cfg(test)]").substringBefore("#[cfg(all(test")
            (url.findAll(code) + quoted.findAll(code)).map { it.groupValues[1] }
                .filterNot { harmlessHost.matches(it.lowercase()) }.map { "${file.name}: $it" }
        }
        assertEquals(emptyList<String>(), hosts)
    }
}
