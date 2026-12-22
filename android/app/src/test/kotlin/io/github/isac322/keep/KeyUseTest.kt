package io.github.isac322.keep

import io.github.isac322.keep.data.KeyUse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeyUseTest {
    // Guards: I11
    @Test
    fun aDeviceKeyLoginDoesNotProveTheOldKeyIsGone() {
        assertEquals(KeyUse.Legacy, KeyUse.afterLogin(null, usedLegacy = false, legacyKeyExists = true))
        assertEquals(KeyUse.Legacy, KeyUse.afterLogin(KeyUse.Legacy, usedLegacy = false, legacyKeyExists = true))
        assertEquals(KeyUse.Switching, KeyUse.afterLogin(KeyUse.Switching, usedLegacy = false, legacyKeyExists = true))
    }

    @Test
    fun confirmedRemovalHoldsUntilTheOldKeyWorksAgain() {
        assertEquals(KeyUse.Removed, KeyUse.afterLogin(KeyUse.Removed, usedLegacy = false, legacyKeyExists = true))
        assertFalse(KeyUse.needsCleanup(KeyUse.Removed, legacyKeyExists = true))
        assertEquals(KeyUse.Legacy, KeyUse.afterLogin(KeyUse.Removed, usedLegacy = true, legacyKeyExists = true))
    }

    @Test
    fun deviceStatesFromEarlierBuildsArePendingWhileTheOldKeyIsStored() {
        assertTrue(KeyUse.needsCleanup(KeyUse.Device, legacyKeyExists = true))
        assertEquals(KeyUse.Legacy, KeyUse.afterLogin(KeyUse.Device, usedLegacy = false, legacyKeyExists = true))
    }

    @Test
    fun phonesWithoutAnOldKeyNeedNoCleanup() {
        assertEquals(KeyUse.Device, KeyUse.afterLogin(null, usedLegacy = false, legacyKeyExists = false))
        assertFalse(KeyUse.needsCleanup(KeyUse.Device, legacyKeyExists = false))
    }
}
