package io.github.isac322.keep.diag

import android.app.Activity
import android.app.Application
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.view.FrameMetrics
import android.view.Window
import io.github.isac322.keep.BuildConfig
import io.github.isac322.keep.core.Machine
import java.io.File
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

internal object DiagSink {
    @Volatile private var capture: Capture? = null
    private val jank = JankFrames()
    private val emulator = Build.FINGERPRINT.startsWith("generic") || Build.MODEL.contains("Emulator") ||
        Build.MODEL.contains("sdk_gphone") || Build.HARDWARE in setOf("goldfish", "ranchu")

    fun install(app: Application, scope: CoroutineScope) {
        val journal = localIo { DiagJournal(File(app.filesDir, "diag")) } ?: return
        val active = Capture(scope, journal, device(app.resources.configuration))
        capture = active
        app.registerActivityLifecycleCallbacks(jank)
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, cause ->
            try {
                active.crash(cause)
            } finally {
                previous?.uncaughtException(thread, cause)
            }
        }
        Diag.event("app.lifecycle", "phase" to "start")
    }

    fun configurationChanged(config: Configuration) {
        capture?.device = device(config)
    }

    fun foreground() {
        Diag.event("app.lifecycle", "phase" to "foreground")
    }

    fun background() {
        jank.flush()
        Diag.event("app.lifecycle", "phase" to "background")
        capture?.flushSoon()
    }

    fun startUploads(machine: () -> Machine?) {
        capture?.startUploads(machine)
    }

    fun record(name: String, fields: Array<out Pair<String, Any?>>) {
        capture?.record(name, fields)
    }

    private fun device(config: Configuration): String =
        "${if (emulator) "emulator" else "device"}:${config.screenWidthDp}x${config.screenHeightDp}dp"
}

private const val UPLOAD_INTERVAL_MS = 30_000L
private const val MAX_BUFFERED_RECORDS = 1024
private const val TAG = "KeepDiag"

private class Capture(
    private val scope: CoroutineScope,
    private val journal: DiagJournal,
    @Volatile var device: String,
) {
    private val bufferLock = Any()
    private var pending = ArrayDeque<ByteArray>()
    private val writeWake = Channel<Unit>(Channel.CONFLATED)
    private val uploadWake = Channel<Unit>(Channel.CONFLATED)
    private val recordsSinceAttempt = AtomicInteger()

    init {
        scope.launch(Dispatchers.IO) {
            for (ignored in writeWake) {
                delay(100) // Coalesce bursts without doing file I/O on the UI thread.
                flush()
            }
        }
    }

    fun record(name: String, fields: Array<out Pair<String, Any?>>) {
        val line = encode(name, fields)
        if (line.size > DIAG_PAYLOAD_BYTES) return
        synchronized(bufferLock) {
            if (pending.size == MAX_BUFFERED_RECORDS) pending.removeFirst()
            pending.addLast(line)
        }
        writeWake.trySend(Unit)
    }

    fun crash(cause: Throwable) {
        val stack = cause.stackTrace
        val fields = Array<Pair<String, Any?>>(1 + minOf(stack.size, 15)) { i ->
            if (i == 0) {
                "exception" to cause.javaClass.name.takeLast(64)
            } else {
                val frame = stack[i - 1]
                "f$i" to "${frame.className}.${frame.methodName}:${frame.lineNumber}".takeLast(64)
            }
        }
        val line = encode("app.crash", fields)
        synchronized(journal) {
            flush()
            localIo { journal.append(ArrayDeque(listOf(line)), sync = true) }
        }
    }

    fun flushSoon() {
        scope.launch(Dispatchers.IO) { flush() }
    }

    private fun encode(name: String, fields: Array<out Pair<String, Any?>>): ByteArray =
        diagLine(System.currentTimeMillis(), name, BuildConfig.VERSION_NAME, device, fields)

    private fun flush() {
        synchronized(journal) {
            val batch = synchronized(bufferLock) {
                if (pending.isEmpty()) return
                pending.also { pending = ArrayDeque() }
            }
            val count = batch.size
            localIo { journal.append(batch) }
            val written = count - batch.size
            if (written > 0) {
                val previous = recordsSinceAttempt.getAndAdd(written)
                if (previous < DIAG_BATCH_SIZE && previous + written >= DIAG_BATCH_SIZE) uploadWake.trySend(Unit)
            }
            if (batch.isNotEmpty()) synchronized(bufferLock) {
                while (batch.isNotEmpty() && pending.size < MAX_BUFFERED_RECORDS) pending.addFirst(batch.removeLast())
            }
        }
    }

    fun startUploads(select: () -> Machine?) {
        scope.launch(Dispatchers.IO) {
            var retrying = false
            while (true) {
                if (retrying) delay(UPLOAD_INTERVAL_MS)
                else withTimeoutOrNull(UPLOAD_INTERVAL_MS) { uploadWake.receive() }
                recordsSinceAttempt.set(0)
                flush()
                val existing = select()
                retrying = existing != null && !upload(existing)
            }
        }
    }

    private suspend fun upload(machine: Machine): Boolean {
        while (true) {
            currentCoroutineContext().ensureActive()
            val read = localIo { synchronized(journal) { journal.next() } } ?: return true
            val ok = try {
                machine.exec(read.command).code == 0u
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            if (!ok) return false
            localIo { synchronized(journal) { journal.confirm(read.end) } }
        }
    }
}

private inline fun <T> localIo(action: () -> T): T? = try {
    action()
} catch (_: IOException) {
    Log.w(TAG, "Local diagnostic storage unavailable")
    null
}

/**
 * Counts frames the app actually rendered, judged against the display's own frame budget.
 * An idle screen renders nothing and reports nothing.
 */
private class JankFrames : Application.ActivityLifecycleCallbacks, Window.OnFrameMetricsAvailableListener {
    private val thread = HandlerThread("keep-frame-metrics").apply { start() }
    private val handler = Handler(thread.looper)
    private var budgetNanos = 16_666_667L
    // Touched only on the metrics thread.
    private var windowStart = 0L
    private var frames = 0
    private var slow = 0
    private var frozen = 0
    private var max = 0L

    override fun onActivityResumed(activity: Activity) {
        val refresh = activity.window.decorView.display?.refreshRate?.takeIf { it > 1f } ?: 60f
        budgetNanos = (1_000_000_000.0 / refresh).toLong()
        activity.window.addOnFrameMetricsAvailableListener(this, handler)
    }

    override fun onActivityPaused(activity: Activity) {
        activity.window.removeOnFrameMetricsAvailableListener(this)
    }

    override fun onFrameMetricsAvailable(window: Window, metrics: FrameMetrics, dropCount: Int) {
        val now = System.nanoTime()
        if (windowStart == 0L) windowStart = now
        val total = metrics.getMetric(FrameMetrics.TOTAL_DURATION)
        frames++
        if (total > budgetNanos * 3 / 2) slow++
        if (total > 700_000_000L) frozen++
        max = maxOf(max, total)
        if (now - windowStart >= 10_000_000_000L) report()
    }

    fun flush() {
        handler.post { report() }
    }

    private fun report() {
        if (frames > 0) {
            Diag.event("ui.frames", "rendered" to frames, "slow" to slow, "frozen" to frozen,
                "maxMs" to max / 1_000_000.0, "budgetMs" to budgetNanos / 1_000_000.0)
        }
        windowStart = 0L
        frames = 0
        slow = 0
        frozen = 0
        max = 0L
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
    override fun onActivityStarted(activity: Activity) = Unit
    override fun onActivityStopped(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit
}
