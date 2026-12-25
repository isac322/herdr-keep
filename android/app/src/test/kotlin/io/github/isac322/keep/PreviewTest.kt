package io.github.isac322.keep

import android.graphics.Bitmap
import android.os.SystemClock
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import androidx.activity.findViewTreeOnBackPressedDispatcherOwner
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assume.assumeNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.ParameterizedRobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLooper
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Not a check: draws the app for preview.sh in the QA skill, which names a request file in
 * KEEP_PREVIEW_REQUEST. Its first line lists the variants; each other line is a step.
 */
@RunWith(ParameterizedRobolectricTestRunner::class)
@Config(application = KeepApp::class)
class PreviewTest(private val variant: String?) {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var keep: KeepAppHarness

    @Test
    fun preview() {
        assumeNotNull(variant)
        val (posture, theme, language, fontScale) = variant!!.split('_')
        fun qualifiers(posture: String) = "$language-" + if (posture == "wide") WIDE else COVER
        RuntimeEnvironment.setQualifiers(qualifiers(posture))
        RuntimeEnvironment.setFontScale(fontScale.toFloat())
        keep = KeepAppHarness(rule)
        keep.app.store.updateSettings { it.copy(appearance = theme) }
        keep.addMachine("mac", threads, facts = projectFacts(
            listOf("tool", "nix-config", "blog", "dotfiles", "homelab", "design-system", "sdk-python", "sdk-typescript", "client/a/site", "client/b/site").map { "/work/$it" }))
        keep.machines.getValue("mac").agents = listOf("claude", "codex", "pi", "opencode", "shell")
        keep.addMachine("server", listOf(thread("deploy", "Watch the staging deploy", ""","lastActivityAt":${minutesAgo(40)}""")),
            facts = projectFacts(listOf("tool", "api-server", "web-dashboard").map { "/work/$it" }))
        keep.launch()

        val dir = File("build/preview/$variant").apply { mkdirs() }
        save(dir, "00-start")
        checkNotNull(REQUEST).readLines().drop(1).forEachIndexed { index, step ->
            val action = step.substringBefore(' ')
            val argument = step.substringAfter(' ', "")
            syncClocks()
            when (action) {
                "tap" -> find(argument).performTouchInput { click() }
                "hold" -> find(argument).let { node ->
                    node.performTouchInput { down(center) }
                    // Views time a long press by the main looper, Compose by its own clock.
                    ShadowLooper.idleMainLooper(1, TimeUnit.SECONDS)
                    rule.mainClock.advanceTimeBy(1000)
                    node.performTouchInput { up() }
                }
                "type" -> input().performTextInput(argument)
                "swipe" -> swipe(argument.substringBefore(' '), argument.substringAfter(' ', ""))
                "back" -> back()
                "fold" -> keep.resizeTo(qualifiers("cover"))
                "unfold" -> keep.resizeTo(qualifiers("wide"))
                "keyboard" -> keep.showKeyboard(if (argument == "off") 0 else 900)
                else -> error("unknown step: $step")
            }
            keep.settle()
            save(dir, "%02d-%s".format(index + 1, step.replace(Regex("[^\\p{L}\\p{N}]+"), "-").trim('-').take(40)))
        }
    }

    /** Saving a screenshot moves only the system clock, and the app would then read a tap as a long press. */
    private fun syncClocks() {
        val lag = SystemClock.uptimeMillis() - rule.mainClock.currentTime
        if (lag > 0) rule.mainClock.advanceTimeBy(lag) else ShadowLooper.idleMainLooper(-lag, TimeUnit.MILLISECONDS)
    }

    private fun window(node: SemanticsNode): View = (node.root as ViewRootForTest).view.rootView

    /**
     * The windows a person can use, bottom first: the topmost that takes focus, which blocks
     * those below it, and hints above that. Test input would otherwise reach covered windows.
     */
    private fun usableWindows(): List<View> {
        val all = rule.onAllNodes(isRoot()).fetchSemanticsNodes().map(::window).distinct()
        val front = all.indexOfLast {
            (it.layoutParams as WindowManager.LayoutParams).flags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE == 0
        }
        return all.drop(front.coerceAtLeast(0))
    }

    private fun usable(): SemanticsMatcher {
        val windows = usableWindows()
        return SemanticsMatcher("in a window that takes input") { window(it) in windows }
    }

    private fun input(): SemanticsNodeInteraction {
        val focused = rule.onAllNodes(isFocused() and hasSetTextAction() and usable())
        return if (focused.fetchSemanticsNodes().isNotEmpty()) focused.onLast()
        else rule.onNode(hasContentDescription(keep.app.getString(R.string.ss_message)) and usable())
    }

    private fun back() {
        val front = usableWindows().first()
        when ((front.layoutParams as WindowManager.LayoutParams).type) {
            // The activity and dialogs have a dispatcher. A menu is a popup, which takes the key.
            WindowManager.LayoutParams.TYPE_BASE_APPLICATION, WindowManager.LayoutParams.TYPE_APPLICATION -> {
                val content = rule.onAllNodes(isRoot()).fetchSemanticsNodes().first { window(it) == front }
                val owner = (content.root as ViewRootForTest).view.findViewTreeOnBackPressedDispatcherOwner()
                checkNotNull(owner).onBackPressedDispatcher.onBackPressed()
            }
            else -> for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
                front.dispatchKeyEvent(KeyEvent(action, KeyEvent.KEYCODE_BACK))
            }
        }
    }

    /** The topmost visible node named [label], exactly or else in part. `@name` is a string resource. */
    private fun find(label: String): SemanticsNodeInteraction {
        val text = if (label.startsWith("@")) resource(label.drop(1)) else label
        require(text.isNotEmpty()) { "the step needs a label" }
        for (exact in listOf(true, false)) {
            val nodes = rule.onAllNodes(usable() and SemanticsMatcher("named '$text'") { node ->
                names(node).any { if (exact) it == text else text in it }
            })
            for (i in nodes.fetchSemanticsNodes().indices.reversed()) if (nodes[i].isDisplayed()) return nodes[i]
        }
        throw AssertionError("nothing on the screen is named '$text'. On the screen:\n${labels()}")
    }

    private fun resource(name: String): String {
        val id = R.string::class.java.fields.find { it.name == name } ?: error("no string resource $name")
        return keep.app.getString(id.getInt(null))
    }

    private fun swipe(direction: String, label: String) {
        val screen = keep.activity.get().window.decorView
        val x = screen.width * 0.5f
        val y = screen.height * 0.4f
        val by = when (direction) {
            "left" -> Offset(-x, 0f)
            "right" -> Offset(x, 0f)
            "up" -> Offset(0f, -y)
            "down" -> Offset(0f, y)
            else -> error("swipe left, right, up or down, not '$direction'")
        }
        if (label.isEmpty()) {
            rule.onAllNodes(isRoot() and usable()).onFirst().performTouchInput { swipe(center - by / 2f, center + by / 2f, 200) }
        } else {
            find(label).performTouchInput { swipe(center, center + by, 200) }
        }
    }

    private fun names(node: SemanticsNode): List<String> = with(node.config) {
        getOrNull(SemanticsProperties.ContentDescription).orEmpty() +
            getOrNull(SemanticsProperties.Text).orEmpty().map { it.text } +
            listOfNotNull(getOrNull(SemanticsProperties.EditableText)?.text)
    }.filter(String::isNotBlank)

    /** What a step can name, with its place in pixels. */
    private fun labels(): String {
        val nodes = rule.onAllNodes(usable() and SemanticsMatcher("named") { names(it).isNotEmpty() })
        return nodes.fetchSemanticsNodes().mapIndexedNotNull { i, node ->
            val at = node.boundsInWindow
            "${names(node).joinToString(" | ")}  [${at.left.toInt()},${at.top.toInt()} ${at.width.toInt()}x${at.height.toInt()}]"
                .takeIf { nodes[i].isDisplayed() }
        }.joinToString("\n")
    }

    private fun save(dir: File, name: String) {
        // Unlike KeepAppHarness.screenshot, this includes dialogs, sheets and menus.
        val image = checkNotNull(InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot())
        File(dir, "$name.png").outputStream().use { image.compress(Bitmap.CompressFormat.PNG, 100, it) }
        val terminals = keep.machines.values.flatMap { it.attached }.filterNot { it.detached }
            .joinToString("") { "\nterminal ${it.size.cols}x${it.size.rows}, resizes ${it.resizes.size}, received ${it.sent}" }
        File(dir, "$name.txt").writeText(labels() + "\n" + terminals + "\n")
    }

    companion object {
        private val REQUEST = System.getenv("KEEP_PREVIEW_REQUEST")?.let(::File)

        /** One thread for each state the sidebar shows. */
        private val threads = listOf(
            thread("approve", "Fix the flaky login test", ""","lastActivityAt":${minutesAgo(1)},"primaryAttention":{"kind":"pending_approval","urgencyRank":6,"elevatesInActive":true}"""),
            thread("input", "로그인 화면 문구 다듬기", ""","lastActivityAt":${minutesAgo(8)},"primaryAttention":{"kind":"awaiting_input","urgencyRank":5,"elevatesInActive":true}"""),
            thread("failed", "Upgrade the database driver to the next major version", ""","lastActivityAt":${minutesAgo(25)},"primaryAttention":{"kind":"failed","urgencyRank":3,"elevatesInActive":true}"""),
            thread("idle", "Explain the cache", ""","lastActivityAt":${minutesAgo(180)}"""),
            thread("pinned", "Release checklist", ""","shelf":"pinned","pinnedAt":1"""),
            thread("working", "Refactor the parser", ""","isWorkingEffective":true,"workingSince":${minutesAgo(5)}"""),
            thread("snoozed", "Clean up old branches", ""","shelf":"snoozed","snoozedUntil":4102444800000"""),
            thread("settled", "Add dark mode", ""","shelf":"settled","settledAt":1"""),
        )

        private fun minutesAgo(minutes: Int) = System.currentTimeMillis() - minutes * 60_000L

        private fun thread(id: String, title: String, extra: String) =
            """{"id":"$id","title":"$title","titleSource":"manual","liveAgent":"claude"$extra}"""

        @JvmStatic
        @ParameterizedRobolectricTestRunner.Parameters(name = "{0}")
        fun variants(): List<Array<Any?>> =
            REQUEST?.useLines { it.first() }?.split(' ')?.map { arrayOf(it) } ?: listOf(arrayOf(null))
    }
}
