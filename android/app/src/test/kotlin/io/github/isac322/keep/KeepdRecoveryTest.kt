package io.github.isac322.keep

import io.github.isac322.keep.core.ConnectInfo
import io.github.isac322.keep.core.KeepdInfo
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.keepRetryDelayMs
import io.github.isac322.keep.ui.noCoreLabel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class KeepdRecoveryTest {
    @Test
    fun aRestartedKeepdIsRetriedSoonAndThenLessOften() {
        assertEquals(1_000L, keepRetryDelayMs(0, seen = true, missing = false))
        val delays = (0..200).map { keepRetryDelayMs(it, seen = true, missing = false) }
        assertEquals(delays.sorted(), delays)
        assertEquals(30_000L, delays.last())
        // The binary can be gone for a moment during an upgrade.
        assertEquals(1_000L, keepRetryDelayMs(0, seen = true, missing = true))
    }

    @Test
    fun aMachineWithoutKeepdIsRarelyPolled() {
        assertTrue((0..200).all { keepRetryDelayMs(it, seen = false, missing = true) >= 5 * 60_000L })
        assertEquals(5 * 60_000L, keepRetryDelayMs(200, seen = false, missing = false))
        assertEquals(5 * 60_000L, keepRetryDelayMs(200, seen = true, missing = true))
    }

    @Test
    fun anEmptyThreadListNamesTheRealReason() {
        assertEquals(R.string.sb_no_machine, noCoreLabel(emptyList()))
        assertEquals(R.string.sb_no_machine, noCoreLabel(listOf(ConnStatus.Connecting, ConnStatus.Failed("x", null))))
        assertEquals(R.string.sb_no_keep, noCoreLabel(listOf(ConnStatus.Connecting, online(keepd = false))))
        assertEquals(R.string.mc_connecting, noCoreLabel(listOf(online(keepd = false), online(keepd = true))))
    }

    private fun online(keepd: Boolean) = ConnStatus.Online(
        ConnectInfo(
            hostKeyFingerprint = "", usedLegacyKey = false, coreId = "", coreName = "", coreVersion = "", hcFeatures = emptyList(),
            keepd = KeepdInfo(available = keepd, version = null, error = null, missing = false),
        ),
    )
}
