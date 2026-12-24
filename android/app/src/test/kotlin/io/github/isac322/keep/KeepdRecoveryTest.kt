package io.github.isac322.keep

import io.github.isac322.keep.core.ConnectInfo
import io.github.isac322.keep.core.KeepdInfo
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.ui.noCoreLabel
import org.junit.Assert.assertEquals
import org.junit.Test

class KeepdRecoveryTest {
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
